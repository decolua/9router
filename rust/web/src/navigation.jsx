import { useLocation, useNavigate, useSearchParams as useQuery } from 'react-router-dom';
import { useMemo } from 'react';
export { useParams } from 'react-router-dom';
export function usePathname(){ return useLocation().pathname; }
export function useSearchParams(){ return useQuery()[0]; }
export function useRouter(){
  const go = useNavigate();
  const path = usePathname();
  return useMemo(() => {
    function navigate(to, replace) {
      // Crossing into the dashboard must run the server session guard.
      if (!path.startsWith('/dashboard') && (to === '/' || to.startsWith('/dashboard'))) {
        if (replace) window.location.replace(to);
        else window.location.assign(to);
        return;
      }
      const { pathname, search, hash } = window.location;
      const target = to.startsWith('#') ? search + to : to;
      const href = target.startsWith('?') || target.startsWith('#') ? pathname + target : target;
      go(target, { replace: replace || href === pathname + search + hash });
    }
    return {
      push: to => navigate(to, false),
      replace: to => navigate(to, true),
      back: () => go(-1),
      forward: () => go(1),
    };
  }, [go, path]);
}
export const notFound = () => <h1>404</h1>;
