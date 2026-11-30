import { createClient } from '@supabase/supabase-js';

// These are public browser settings. The publishable key is designed to be
// exposed in client applications; authorization is enforced by Supabase Auth
// and Row Level Security, never by hiding this key.
const supabaseUrl =
  import.meta.env.VITE_SUPABASE_URL ??
  'https://fggsishneoasaycgwdqw.supabase.co';

const supabasePublishableKey =
  import.meta.env.VITE_SUPABASE_ANON_KEY ??
  'sb_publishable_Gk-Z5X3HisJJgkWLXGnQ4g_vf7-rEmx';

if (!supabaseUrl || !supabasePublishableKey) {
  throw new Error('EcoVolt browser Supabase configuration is unavailable.');
}

export const supabase = createClient(supabaseUrl, supabasePublishableKey, {
  auth: {
    persistSession: true,
    autoRefreshToken: true,
    detectSessionInUrl: true,
  },
});
