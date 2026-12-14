/* Supabase 邮箱登录与管理员身份；无配置时安静降级，不影响预测。 */
window.ACCOUNT = (function () {
  let client = null, user = null, admin = false, ready = null;
  const listeners = new Set();
  const cfg = window.APP_CONFIG || {};
  const configured = /^https:\/\/.+\.supabase\.co\/?$/.test(cfg.SUPABASE_URL || '') && !!(cfg.SUPABASE_ANON_KEY || '').trim();
  function emit() { listeners.forEach(fn => { try { fn({ user, isAdmin: admin, configured }); } catch (e) {} }); }
  async function refreshAdmin() {
    admin = false;
    if (!client || !user) return;
    const { data, error } = await client.from('admin_members').select('user_id').eq('user_id', user.id).maybeSingle();
    admin = !error && !!data;
  }
  function init() {
    if (ready) return ready;
    ready = (async () => {
      if (!configured || !window.supabase || !window.supabase.createClient) return { user: null, isAdmin: false, configured };
      client = window.supabase.createClient(cfg.SUPABASE_URL, cfg.SUPABASE_ANON_KEY, { auth: { persistSession: true, autoRefreshToken: true, detectSessionInUrl: true } });
      const { data } = await client.auth.getSession();
      user = data.session ? data.session.user : null;
      await refreshAdmin();
      client.auth.onAuthStateChange((event, session) => {
        user = session ? session.user : null;
        if (event === 'SIGNED_IN' || event === 'TOKEN_REFRESHED') refreshAdmin().then(emit);
        else { admin = false; emit(); }
      });
      emit();
      return { user, isAdmin: admin, configured };
    })();
    return ready;
  }
  async function signIn(email, redirectTo) {
    if (!client) throw new Error('尚未配置 Supabase，无法登录同步');
    const { error } = await client.auth.signInWithOtp({ email: String(email || '').trim(), options: { emailRedirectTo: redirectTo || location.href.split('#')[0] } });
    if (error) throw error;
  }
  async function signOut() { if (client) { const { error } = await client.auth.signOut(); if (error) throw error; } user = null; admin = false; emit(); }
  return {
    init, signIn, signOut,
    getClient: () => client,
    getUser: () => user,
    isAdmin: () => admin,
    isConfigured: () => configured,
    onChange: fn => { listeners.add(fn); return () => listeners.delete(fn); },
  };
})();
