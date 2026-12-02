// HTTP Basic credentials for protected Acquia environments. They are applied
// to the browser context, scoped to the target origin, and are never placed in
// scenario URLs: Backstop copies scenario URLs into report.json and config.js,
// which CI stores as artifacts.
const variables = ['LOWER_ENVIR_AUTH_USER', 'LOWER_ENVIR_AUTH_PASS'];

function credentials(target) {
  // Trim leading and trailing quotes off of the auth variables. This works
  // around docker-compose's handling of environment variables with quotes.
  const values = variables.map(name => (process.env[name] ?? '').replace(/(^["']|["']$)/g, ''));
  const missing = variables.filter((name, index) => !values[index]);
  if (missing.length) {
    throw new Error(`Missing Backstop HTTP authentication for target "${target}": ${missing.join(', ')}. For ddev backstop, add these variables to .ddev/.env. See backstop/README.md.`);
  }
  return { username: values[0], password: values[1] };
}

// True when both variables are set, for targets where credentials are optional.
function available() {
  return variables.every(name => (process.env[name] ?? '').replace(/(^["']|["']$)/g, '') !== '');
}

// Basic credentials sent with the first request to the target origin. Some
// environments answer unauthenticated clients with 503 instead of a 401
// challenge, so waiting for a challenge is not enough.
function authorization(target) {
  const { username, password } = credentials(target);
  return `Basic ${Buffer.from(`${username}:${password}`).toString('base64')}`;
}

module.exports = { credentials, available, authorization };
