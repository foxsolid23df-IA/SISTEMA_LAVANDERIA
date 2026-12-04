import { supabase } from '../supabase';

/**
 * Obtiene el usuario autenticado actual desde la sesión en memoria/localStorage
 * sin disparar una petición HTTP extra a /auth/v1/user en cada operación.
 * Mantiene fallback a supabase.auth.getUser() para compatibilidad y tests.
 */
export async function getCurrentUser() {
  if (typeof supabase.auth?.getSession === 'function') {
    try {
      const { data, error } = await supabase.auth.getSession();
      if (!error && data?.session?.user) {
        return data.session.user;
      }
    } catch {
      // Fallback a getUser() abajo
    }
  }

  if (typeof supabase.auth?.getUser === 'function') {
    const { data, error } = await supabase.auth.getUser();
    if (error) throw error;
    return data?.user || null;
  }

  return null;
}
