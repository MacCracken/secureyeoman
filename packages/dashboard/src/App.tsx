import { Routes, Route, Navigate, useLocation } from 'react-router-dom';
import { Shield } from 'lucide-react';
import { DashboardLayout } from './components/DashboardLayout';
import { LoginPage } from './pages/LoginPage';
import { OfflineBanner } from './components/OfflineBanner';
import { useAuth } from './hooks/useAuth';
import { SidebarProvider } from './hooks/useSidebar';
import { LicenseProvider } from './hooks/useLicense';

function App() {
  const { isAuthenticated, isLoading: authLoading } = useAuth();
  const { pathname, search, state } = useLocation();
  // Where the visitor was going, or was when the session ended
  const from = (state as { from?: string } | null)?.from ?? '/';

  if (authLoading) {
    return (
      <div className="min-h-screen bg-background flex items-center justify-center">
        <Shield className="w-8 h-8 text-primary animate-pulse" />
      </div>
    );
  }

  return (
    <SidebarProvider>
      <Routes>
        <Route
          path="/login"
          element={isAuthenticated ? <Navigate to={from} replace /> : <LoginPage />}
        />
        <Route
          path="/*"
          element={
            isAuthenticated ? (
              // Inside, because the licence is told only to who has signed in
              <LicenseProvider>
                <DashboardLayout />
              </LicenseProvider>
            ) : (
              <Navigate to="/login" replace state={{ from: pathname + search }} />
            )
          }
        />
      </Routes>
      <OfflineBanner />
    </SidebarProvider>
  );
}

export default App;
