import { lazy, Suspense } from 'react';
import { BrowserRouter, Navigate, Route, Routes } from 'react-router-dom';
import { ViewerPage } from './pages/ViewerPage';

const AdminRoutes = lazy(() =>
  import('./pages/AdminRoutes').then((m) => ({ default: m.AdminRoutes }))
);

export function App() {
  return (
    <BrowserRouter>
      <Routes>
        <Route path="/" element={<ViewerPage />} />
        <Route
          path="/admin/*"
          element={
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
              <AdminRoutes />
            </Suspense>
          }
        />
        <Route path="*" element={<Navigate to="/" replace />} />
      </Routes>
    </BrowserRouter>
  );
}

export default App;
