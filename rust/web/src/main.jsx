import { lazy, Suspense } from 'react';
import { createRoot } from 'react-dom/client';
import { BrowserRouter, Routes, Route, Outlet, useLocation } from 'react-router-dom';
import '@fontsource-variable/inter';
import './app/globals.css';
import { ThemeProvider } from './shared/components/ThemeProvider';
import { RuntimeI18nProvider } from './i18n/RuntimeI18nProvider';
import Dashboard from './app/(dashboard)/layout';
function PageRoute({ Page }) {
  const { pathname } = useLocation();
  return <Page key={pathname} />;
}
const routes = Object.entries(import.meta.glob('./app/**/page.js')).map(([file,load]) => {
  const path = file.slice('./app'.length,-'/page.js'.length).replace('/(dashboard)','').replace(/\[(\w+)\]/g,':$1') || '/';
  const Page = lazy(load);
  return {path, page:<Route key={path} path={path} caseSensitive element={<PageRoute Page={Page}/>}/>};
});
const group = dashboard => routes.filter(({path})=>path.startsWith('/dashboard')===dashboard).map(({page})=>page);
createRoot(document.getElementById('root')).render(<BrowserRouter future={{ v7_startTransition: true }}><ThemeProvider><RuntimeI18nProvider>
  <Suspense fallback={null}><Routes>
    {group(false)}
    <Route element={<Dashboard><Outlet/></Dashboard>}>{group(true)}</Route>
    <Route path="*" element={<h1>404</h1>}/>
  </Routes></Suspense>
</RuntimeI18nProvider></ThemeProvider></BrowserRouter>);
