// Entry point: loads config, creates the Supabase API, starts the app.

import { startApp } from './app.js';

function fail(message) {
  document.getElementById('view-loading').hidden = true;
  document.getElementById('fatal-message').innerHTML = message;
  document.getElementById('view-fatal').hidden = false;
}

const params = new URLSearchParams(location.search);
const isLocal = ['localhost', '127.0.0.1', '[::1]'].includes(location.hostname);

if (params.has('harness') && isLocal) {
  // Local UI harness: in-memory backend, never used in production.
  const { createFakeApi } = await import('../tests/fake-api.js');
  const api = createFakeApi({ latency: 250 });
  window.fairpicksFake = api; // e.g. fairpicksFake.failNext('end') to test Retry
  startApp({ api });
} else {
  let config = null;
  try {
    config = (await import('./config.js')).default;
  } catch {
    /* handled below */
  }
  if (!config?.SUPABASE_URL || !config?.SUPABASE_ANON_KEY || /YOUR-|your-/.test(config.SUPABASE_URL)) {
    fail(
      'Supabase is not configured yet. Copy <code>js/config.example.js</code> to <code>js/config.js</code> and add your project URL and public anon key. See README.md.',
    );
  } else {
    try {
      const { createSupabaseApi } = await import('./data/api.js');
      startApp({ api: createSupabaseApi({ url: config.SUPABASE_URL, anonKey: config.SUPABASE_ANON_KEY }) });
    } catch (e) {
      fail('Could not load the Supabase client. Check your internet connection and reload.');
      console.error(e);
    }
  }
}
