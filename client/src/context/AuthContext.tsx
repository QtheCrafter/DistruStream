import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import { api, setUnauthorizedHandler } from '../lib/api';
import type { AdminUser } from '../types';

interface AuthContextValue {
  user: AdminUser | null;
  loading: boolean;
  login: (username: string, password: string) => Promise<void>;
  logout: () => Promise<void>;
  refresh: () => Promise<void>;
  clearAuth: () => void;
}

const AuthContext = createContext<AuthContextValue | null>(null);

export function AuthProvider({ children }: { children: ReactNode }) {
  const [user, setUser] = useState<AdminUser | null>(null);
  const [loading, setLoading] = useState(true);
  const authSeqRef = useRef(0);

  const clearAuth = useCallback(() => {
    authSeqRef.current += 1;
    setUser(null);
    setLoading(false);
  }, []);

  const refresh = useCallback(async () => {
    const seq = ++authSeqRef.current;
    try {
      const res = await api.getMe();
      if (authSeqRef.current === seq) {
        setUser(res.authenticated ? res.user : null);
      }
    } catch {
      if (authSeqRef.current === seq) {
        setUser(null);
      }
    } finally {
      if (authSeqRef.current === seq) {
        setLoading(false);
      }
    }
  }, []);

  useEffect(() => {
    setUnauthorizedHandler(clearAuth);
    void refresh();
    return () => {
      setUnauthorizedHandler(null);
    };
  }, [clearAuth, refresh]);

  const login = useCallback(async (username: string, password: string) => {
    const seq = ++authSeqRef.current;
    try {
      const res = await api.login(username, password);
      if (authSeqRef.current === seq) {
        setUser(res.user);
      }
    } finally {
      if (authSeqRef.current === seq) {
        setLoading(false);
      }
    }
  }, []);

  const logout = useCallback(async () => {
    const seq = ++authSeqRef.current;
    await api.logout();
    if (authSeqRef.current === seq) {
      setUser(null);
    }
  }, []);

  return (
    <AuthContext.Provider value={{ user, loading, login, logout, refresh, clearAuth }}>
      {children}
    </AuthContext.Provider>
  );
}

export function useAuth(): AuthContextValue {
  const ctx = useContext(AuthContext);
  if (!ctx) {
    throw new Error('useAuth must be used inside AuthProvider');
  }
  return ctx;
}
