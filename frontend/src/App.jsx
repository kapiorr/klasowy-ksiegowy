import { lazy, Suspense } from 'react';
import { BrowserRouter, Routes, Route, Navigate } from 'react-router-dom';
import { AuthProvider, useAuth } from './context/AuthContext.jsx';
import Layout from './components/Layout.jsx';
import Login from './pages/Login.jsx';
import ResetHasla from './pages/ResetHasla.jsx';
const Dashboard = lazy(() => import('./pages/Dashboard.jsx'));
const Skladki = lazy(() => import('./pages/Skladki.jsx'));
const SkladkaDetail = lazy(() => import('./pages/SkladkaDetail.jsx'));
const Ucznowie = lazy(() => import('./pages/Ucznowie.jsx'));
const Uzytkownicy = lazy(() => import('./pages/Uzytkownicy.jsx'));
const Backup = lazy(() => import('./pages/Backup.jsx'));
const Ustawienia = lazy(() => import('./pages/Ustawienia.jsx'));
const Logi = lazy(() => import('./pages/Logi.jsx'));
const Statystyki = lazy(() => import('./pages/Statystyki.jsx'));
const Mailing = lazy(() => import('./pages/Mailing.jsx'));
import Zablokowany from './pages/Zablokowany.jsx';
const Prywatnosc = lazy(() => import('./pages/Prywatnosc.jsx'));
import { DialogProvider } from './components/Dialog.jsx';
import StepUpModal from './components/StepUpModal.jsx';

function Protected({ children, onlyAdmin = false, onlyKsiegowy = false, onlyKsiegowyOrPelny = false }) {
  const { user, loading } = useAuth();
  if (loading) return null;
  if (!user) return <Navigate to="/login" replace />;
  if (onlyAdmin && user.rola !== 'admin') return <Navigate to="/" replace />;
  if (onlyKsiegowy && !['admin', 'ksiegowy'].includes(user.rola)) return <Navigate to="/" replace />;
  if (onlyKsiegowyOrPelny && !['admin', 'ksiegowy', 'podglad_pelny', 'podglad'].includes(user.rola)) return <Navigate to="/" replace />;
  return children;
}

export default function App() {
  return (
    <DialogProvider>
    <AuthProvider>
      <StepUpModal />
      <BrowserRouter>
        <Suspense fallback={null}>
        <Routes>
          <Route path="/login" element={<Login />} />
          <Route path="/reset-hasla" element={<ResetHasla />} />
          <Route path="/zablokowany" element={<Zablokowany />} />
          <Route path="/prywatnosc" element={<Prywatnosc />} />
          <Route path="/" element={<Protected><Layout /></Protected>}>
            <Route index element={<Dashboard />} />
            <Route path="skladki" element={<Skladki />} />
            <Route path="skladki/:id" element={<SkladkaDetail />} />
            <Route path="ucznowie" element={<Protected onlyKsiegowyOrPelny><Ucznowie /></Protected>} />
            <Route path="uzytkownicy" element={<Protected onlyKsiegowy><Uzytkownicy /></Protected>} />
            <Route path="backup" element={<Protected onlyAdmin><Backup /></Protected>} />
            <Route path="logi" element={<Protected onlyAdmin><Logi /></Protected>} />
            <Route path="statystyki" element={<Protected onlyAdmin><Statystyki /></Protected>} />
            <Route path="mailing" element={<Protected onlyKsiegowy><Mailing /></Protected>} />
            <Route path="ustawienia" element={<Ustawienia />} />
          </Route>
        </Routes>
        </Suspense>
      </BrowserRouter>
    </AuthProvider>
    </DialogProvider>
  );
}
