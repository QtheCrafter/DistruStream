import { lazy, Suspense } from 'react';
import { Navigate, Route, Routes } from 'react-router-dom';
import { AuthProvider } from '../context/AuthContext';

const AdminLoginPage = lazy(() =>
  import('./AdminLoginPage').then((m) => ({ default: m.AdminLoginPage }))
);
const AdminPage = lazy(() =>
  import('./AdminPage').then((m) => ({ default: m.AdminPage }))
);

export function AdminRoutes() {
  return (
    <AuthProvider>
      <Suspense
        fallback={
          <div
            role="status"
            className="flex min-h-screen items-center justify-center bg-canvas text-sm text-fg-secondary"
          >
            Loading…
          </div>
        }
      >
        <Routes>
          <Route path="login" element={<AdminLoginPage />} />
          <Route index element={<AdminPage />} />
          <Route path="*" element={<Navigate to="/admin" replace />} />
        </Routes>
      </Suspense>
    </AuthProvider>
  );
}
