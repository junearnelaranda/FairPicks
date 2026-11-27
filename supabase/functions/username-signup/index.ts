// FairPicks — create an organizer account from a USERNAME + password.
//
// Supabase Auth identifies users by email, so each username maps to an
// internal address `<username>@users.fairpicks.invalid` (the .invalid TLD is
// reserved and can never receive mail). The account is created here, on the
// server, with the service-role key and already confirmed, so no email is
// ever sent. The browser then signs in with signInWithPassword.
//
// The service-role key is provided automatically to Edge Functions as
// SUPABASE_SERVICE_ROLE_KEY. It never reaches the browser.

import { createClient } from 'npm:@supabase/supabase-js@2';

export const USERNAME_DOMAIN = 'users.fairpicks.invalid'; // keep in sync with js/data/api.js
const USERNAME_RE = /^[a-z0-9][a-z0-9._-]{2,23}$/;

const cors = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...cors, 'Content-Type': 'application/json' } });

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: cors });
  if (req.method !== 'POST') return json({ error: 'Method not allowed.' }, 405);

  let body: { username?: unknown; password?: unknown };
  try {
    body = await req.json();
  } catch {
    return json({ error: 'Invalid request.' }, 400);
  }

  const username = String(body.username ?? '').trim().toLowerCase();
  const password = String(body.password ?? '');

  if (!USERNAME_RE.test(username)) {
    return json(
      { error: 'Usernames are 3–24 characters: letters, numbers, dots, dashes or underscores, starting with a letter or number.' },
      400,
    );
  }
  if (password.length < 8 || password.length > 72) {
    return json({ error: 'Passwords need 8 to 72 characters.' }, 400);
  }

  const admin = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!, {
    auth: { persistSession: false, autoRefreshToken: false },
  });

  const { error } = await admin.auth.admin.createUser({
    email: `${username}@${USERNAME_DOMAIN}`,
    password,
    email_confirm: true,
    user_metadata: { username, role: 'organizer' },
  });

  if (error) {
    if (/already|registered|exists/i.test(error.message)) {
      return json({ error: 'That username is taken. Try another one.' }, 409);
    }
    if (/password/i.test(error.message)) return json({ error: error.message }, 400);
    console.error('createUser failed:', error.message);
    return json({ error: 'Could not create the account. Please try again.' }, 500);
  }

  return json({ ok: true, username }, 201);
});
