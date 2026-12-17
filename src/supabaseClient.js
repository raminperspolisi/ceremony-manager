import { createClient } from '@supabase/supabase-js';

const viteEnv = import.meta.env || {};
const nodeEnv = typeof process === 'undefined' ? {} : process.env;

export const SUPABASE_URL = viteEnv.VITE_SUPABASE_URL
  || nodeEnv.VITE_SUPABASE_URL
  || 'https://nqerbvzkwsrumcnkxwxs.supabase.co';
export const SUPABASE_ANON_KEY = viteEnv.VITE_SUPABASE_ANON_KEY
  || nodeEnv.VITE_SUPABASE_ANON_KEY
  || 'sb_publishable_hnpylFDXeJgZa7NWGGETZA_79HJ7F-z';

export const supabase = createClient(SUPABASE_URL, SUPABASE_ANON_KEY);
