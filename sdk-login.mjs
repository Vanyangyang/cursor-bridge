// One-time sign-in for the SDK route, done by the user in their own browser.
// The SDK stores the key in ~/.cursor/sdk/auth.json. It is never printed here.
import { Cursor } from '@cursor/sdk';

const status = await Cursor.auth.status();
if (status.status === 'logged-in' && !process.argv.includes('--again')) {
  console.log('Already signed in.');
} else {
  await Cursor.auth.login({ apiKeyName: 'cursor-bridge', onLoginUrl: url => console.log(`Open this page to approve:\n${url}`) });
  console.log('Signed in.');
}
