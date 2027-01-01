import { createContext, useContext, useState, useEffect } from 'react';
import { logout as apiLogout } from '../api.js';

const AuthContext = createContext(null);

export function AuthProvider({ children }) {
  const [user, setUser] = useState(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    // Sesja siedzi w httpOnly cookie; tu trzymamy tylko dane do wyświetlenia.
    // Wygasłą sesję wykryje pierwsze żądanie do API (401 → przekierowanie do logowania).
    try {
      const stored = localStorage.getItem('user');
      if (stored) setUser(JSON.parse(stored));
    } catch {
      localStorage.removeItem('user');
    }
    localStorage.removeItem('token'); // pozostałość po starszej wersji
    setLoading(false);
  }, []);

  const login = (data) => {
    localStorage.setItem('user', JSON.stringify(data.user));
    setUser(data.user);
  };

  const logout = () => {
    apiLogout().catch(() => {}); // wyczyść httpOnly cookie na serwerze
    localStorage.removeItem('user');
    setUser(null);
  };

  return (
    <AuthContext.Provider value={{ user, login, logout, loading }}>
      {children}
    </AuthContext.Provider>
  );
}

export const useAuth = () => useContext(AuthContext);
